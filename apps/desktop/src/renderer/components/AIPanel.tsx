import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Approval,
  ApprovalStatus,
  ClarificationQuestion,
  ChatMessage,
  HelperAskResult,
  ImplementationPlan,
  ModelInfo,
  PlanStep,
  Task,
  TaskKind,
  TaskStatus,
  VerificationResult,
} from '@agentic-ide/contracts';
import type { HostStatus } from '@agentic-ide/workspace-host';
import { api, errorCode, errorMessage } from '../api';
import { CloseIcon, PlayIcon } from './Icons';

function statusChipClass(status: TaskStatus): string {
  const map: Record<TaskStatus, string> = {
    queued: 'ai-orc-chip-muted',
    running: 'ai-orc-chip-running',
    'awaiting-approval': 'ai-orc-chip-approval',
    completed: 'ai-orc-chip-ok',
    failed: 'ai-orc-chip-error',
    cancelled: 'ai-orc-chip-muted',
  };
  return map[status] ?? 'ai-orc-chip-muted';
}

function statusLabel(status: TaskStatus): string {
  const map: Record<TaskStatus, string> = {
    queued: 'Queued',
    running: 'Running',
    'awaiting-approval': 'Awaiting Approval',
    completed: 'Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
  };
  return map[status] ?? status;
}

function approvalStatusClass(status: ApprovalStatus): string {
  const map: Record<ApprovalStatus, string> = {
    pending: 'ai-orc-chip-approval',
    approved: 'ai-orc-chip-ok',
    rejected: 'ai-orc-chip-error',
    expired: 'ai-orc-chip-muted',
  };
  return map[status] ?? 'ai-orc-chip-muted';
}

function stepStatusClass(status: PlanStep['status']): string {
  const map: Record<PlanStep['status'], string> = {
    pending: 'ai-orc-chip-muted',
    running: 'ai-orc-chip-running',
    completed: 'ai-orc-chip-ok',
    failed: 'ai-orc-chip-error',
    skipped: 'ai-orc-chip-muted',
  };
  return map[status] ?? 'ai-orc-chip-muted';
}

export function AIPanel({
  projectId,
  onClose,
  onToast,
}: {
  projectId: string | null;
  onClose: () => void;
  onToast: (kind: 'info' | 'success' | 'error', message: string) => void;
}) {
  const [ollamaAvailable, setOllamaAvailable] = useState<boolean | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const selectedProjectId = projectId;
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [projectRoots, setProjectRoots] = useState<Map<string, string>>(new Map());
  const [coderGoal, setCoderGoal] = useState('');
  const [helperQuestion, setHelperQuestion] = useState('');
  const [helperChatQuestion, setHelperChatQuestion] = useState('');
  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [chatAnswer, setChatAnswer] = useState<string>('');
  const [chatWorking, setChatWorking] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  // Selected task detail
  const [plan, setPlan] = useState<ImplementationPlan | null>(null);
  const [clarification, setClarification] = useState<{
    questions: ClarificationQuestion[];
    reason: string;
  } | null>(null);
  const [verificationResults, setVerificationResults] = useState<
    VerificationResult[]
  >([]);

  const load = useCallback(async () => {
    if (!selectedProjectId) {
      setOllamaAvailable(null);
      setModels([]);
      setTasks([]);
      setApprovals([]);
      setProjectRoots(new Map());
      return;
    }
    try {
      const [available, listed, status] = await Promise.all([
        api.request('orchestration.ollama.list', {}),
        api.request('orchestration.tasks.approvals', { projectId: selectedProjectId }),
        api.request('host.status', {}),
      ]);
      setOllamaAvailable(true);
      setModels((available as { models: ModelInfo[] }).models);
      setApprovals((listed as { approvals: Approval[] }).approvals);
      // Build projectId -> rootPath map from host status
      const roots = new Map<string, string>();
      for (const p of (status as HostStatus).projects) {
        roots.set(p.projectId, p.root);
      }
      setProjectRoots(roots);
    } catch {
      setOllamaAvailable(false);
      setModels([]);
      setApprovals([]);
      setProjectRoots(new Map());
    }
    try {
      const tasksResult = await api.request('orchestration.tasks.list', {
        projectId: selectedProjectId,
      });
      setTasks((tasksResult as { tasks: Task[] }).tasks);
    } catch {
      setTasks([]);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => clearInterval(timer);
  }, [load, refreshKey, selectedProjectId]);

  // Load detail for selected task.
  useEffect(() => {
    if (!selectedTaskId || !selectedProjectId) {
      setPlan(null);
      setClarification(null);
      setVerificationResults([]);
      return;
    }
    (async () => {
      try {
        const planResult = await api.request('orchestration.coder.plan', {
          projectId: selectedProjectId,
          taskId: selectedTaskId,
          rootPath: projectRoots.get(selectedProjectId) ?? '',
        });
        setPlan((planResult as { plan: ImplementationPlan }).plan);
      } catch {
        // Plan may not exist yet.
      }
    })();
  }, [selectedTaskId, selectedProjectId]);

  const handleCreateCoder = useCallback(async () => {
    if (!selectedProjectId || !coderGoal.trim()) return;
    setCreatingTask(true);
    try {
      await api.request('orchestration.tasks.create', {
        projectId: selectedProjectId,
        kind: 'coder',
        label: 'Coder task',
        description: coderGoal.trim(),
      });
      setCoderGoal('');
      setRefreshKey((k) => k + 1);
      onToast('info', 'Coder task created — it will await your approval before changing files.');
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setCreatingTask(false);
    }
  }, [selectedProjectId, coderGoal, onToast]);

  const handleCreateHelper = useCallback(async () => {
    if (!selectedProjectId || !helperQuestion.trim()) return;
    try {
      await api.request('orchestration.tasks.create', {
        projectId: selectedProjectId,
        kind: 'helper',
        label: 'Helper question',
        description: helperQuestion.trim(),
      });
      setHelperQuestion('');
      setRefreshKey((k) => k + 1);
      onToast('info', 'Helper task created.');
    } catch (cause) {
      onToast('error', errorMessage(cause));
    }
  }, [selectedProjectId, helperQuestion, onToast]);

  const handleApprove = useCallback(
    async (approvalId: string) => {
      try {
        await api.request('orchestration.tasks.approve', { approvalId });
        setRefreshKey((k) => k + 1);
        onToast('success', 'Approval applied.');
      } catch (cause) {
        onToast('error', errorMessage(cause));
      }
    },
    [onToast],
  );

  const handleReject = useCallback(
    async (approvalId: string) => {
      try {
        await api.request('orchestration.tasks.reject', { approvalId });
        setRefreshKey((k) => k + 1);
        onToast('info', 'Approval rejected.');
      } catch (cause) {
        onToast('error', errorMessage(cause));
      }
    },
    [onToast],
  );

  const handleAsk = useCallback(async () => {
    if (!selectedProjectId || !helperChatQuestion.trim() || chatWorking) return;
    const question = helperChatQuestion.trim();
    setHelperChatQuestion('');
    setChatWorking(true);
    setChatAnswer('');
    const history = [...chatHistory, { role: 'user', content: question } as ChatMessage];
    try {
      const result = await api.request('orchestration.helper.ask', {
        projectId: selectedProjectId,
        taskId: null,
        conversationId: null,
        rootPath: projectRoots.get(selectedProjectId) ?? '',
        question,
        history,
      });
      setChatAnswer((result as HelperAskResult).answer);
      setChatHistory([...history, { role: 'assistant', content: (result as HelperAskResult).answer } as ChatMessage]);
      setRefreshKey((k) => k + 1);
      onToast('info', 'Helper answered.');
    } catch (cause) {
      onToast('error', errorMessage(cause));
    } finally {
      setChatWorking(false);
    }
  }, [selectedProjectId, helperChatQuestion, chatWorking, chatHistory, onToast]);

  const handleClarify = useCallback(async () => {
    if (!selectedTaskId || !selectedProjectId) return;
    try {
      const result = await api.request('orchestration.coder.clarify', {
        projectId: selectedProjectId,
        taskId: selectedTaskId,
        goal: '',
        rootPath: projectRoots.get(selectedProjectId) ?? '',
      });
      const clar = (result as { clarification: { questions: ClarificationQuestion[]; reason: string } | null }).clarification;
      setClarification(clar ? { questions: clar.questions, reason: clar.reason } : null);
      onToast('info', clar ? 'Clarification questions generated.' : 'No clarification needed.');
    } catch (cause) {
      onToast('error', errorMessage(cause));
    }
  }, [selectedTaskId, selectedProjectId, projectRoots, onToast]);

  const handleRespondToClarification = useCallback(async () => {
    if (!selectedTaskId || !selectedProjectId || !clarification) return;
    // For the MVP, auto-accept the first suggested answer for each question.
    const answers = clarification.questions.map((q) => ({
      questionId: q.id,
      answer: q.suggestedAnswer ?? (q.options[0] ?? ''),
    }));
    try {
      await api.request('orchestration.coder.respondToClarification', {
        projectId: selectedProjectId,
        taskId: selectedTaskId,
        answers,
      });
      setClarification(null);
      setRefreshKey((k) => k + 1);
      onToast('success', 'Clarification answers submitted.');
    } catch (cause) {
      onToast('error', errorMessage(cause));
    }
  }, [selectedTaskId, selectedProjectId, clarification, onToast]);

  const handlePlan = useCallback(async () => {
    if (!selectedTaskId || !selectedProjectId) return;
    try {
      const result = await api.request('orchestration.coder.plan', {
        projectId: selectedProjectId,
        taskId: selectedTaskId,
        rootPath: projectRoots.get(selectedProjectId) ?? '',
      });
      setPlan((result as { plan: ImplementationPlan }).plan);
      onToast('info', 'Plan generated.');
    } catch (cause) {
      onToast('error', errorMessage(cause));
    }
  }, [selectedTaskId, selectedProjectId, projectRoots, onToast]);

  const handleImplement = useCallback(async () => {
    if (!selectedTaskId || !selectedProjectId || !plan) return;
    try {
      await api.request('orchestration.coder.implement', {
        projectId: selectedProjectId,
        taskId: selectedTaskId,
        planId: plan.id,
        rootPath: projectRoots.get(selectedProjectId) ?? '',
      });
      setRefreshKey((k) => k + 1);
      onToast('info', 'Change proposals created — review and approve them.');
    } catch (cause) {
      onToast('error', errorMessage(cause));
    }
  }, [selectedTaskId, selectedProjectId, plan, projectRoots, onToast]);

  const handleVerify = useCallback(async () => {
    if (!selectedTaskId || !selectedProjectId) return;
    try {
      const result = await api.request('orchestration.coder.verify', {
        projectId: selectedProjectId,
        taskId: selectedTaskId,
        checks: ['lint', 'test'],
        rootPath: projectRoots.get(selectedProjectId) ?? '',
      });
      setVerificationResults((result as { results: VerificationResult[] }).results);
      onToast('info', 'Verification complete.');
    } catch (cause) {
      onToast('error', errorMessage(cause));
    }
  }, [selectedTaskId, selectedProjectId, projectRoots, onToast]);

  const selectedTask = useMemo(() => tasks.find((t) => t.id === selectedTaskId) ?? null, [tasks, selectedTaskId]);
  const pendingApprovals = useMemo(() => approvals.filter((a) => a.status === 'pending'), [approvals]);

  return (
    <section className="ai-orc-panel">
      <header className="ai-orc-header">
        <div className="ai-orc-title">
          <span className="brand-orb small" />
          <span>AI Orchestration</span>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title="Close panel">
          <CloseIcon size={16} />
        </button>
      </header>

      <div className="ai-orc-body">
        {!selectedProjectId ? (
          <div className="ai-orc-empty">Open a project to use AI orchestration.</div>
        ) : (
          <>
            {/* Ollama status */}
            <div className="ai-orc-section">
              <div className="ai-orc-section-header">
                <span className="ai-orc-section-title">Inference (Ollama)</span>
                <span
                  className={`ai-orc-status-pill ${
                    ollamaAvailable === null ? 'checking' : ollamaAvailable ? 'online' : 'offline'
                  }`}
                >
                  {ollamaAvailable === null ? 'Checking…' : ollamaAvailable ? 'Online' : 'Offline'}
                </span>
              </div>
              {ollamaAvailable === false ? (
                <div className="callout warning">
                  <span>Ollama is not reachable. AI features are unavailable until Ollama is running on the AI Box.</span>
                </div>
              ) : (
                <div className="ai-orc-models">
                  {models.length === 0 ? (
                    <span className="ai-orc-muted">No models discovered.</span>
                  ) : (
                    models.map((model) => (
                      <div key={model.name} className="ai-orc-model-row">
                        <span className="ai-orc-model-name">{model.name}</span>
                        <span className="ai-orc-model-size">
                          {(model.size / 1024 / 1024 / 1024).toFixed(1)} GB
                        </span>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>

            {/* Tasks */}
            <div className="ai-orc-section">
              <div className="ai-orc-section-header">
                <span className="ai-orc-section-title">Tasks</span>
              </div>
              <div className="ai-orc-task-form">
                <input
                  className="ai-orc-input"
                  placeholder="Coder goal (e.g. 'Add a dark mode toggle')"
                  value={coderGoal}
                  onChange={(e) => setCoderGoal(e.target.value)}
                  disabled={creatingTask}
                />
                <button
                  type="button"
                  className="btn primary"
                  onClick={handleCreateCoder}
                  disabled={creatingTask || !coderGoal.trim()}
                >
                  <PlayIcon size={13} />
                  <span className="btn-text">Coder</span>
                </button>
              </div>
              <div className="ai-orc-task-list">
                {tasks.length === 0 ? (
                  <div className="ai-orc-muted">No tasks yet.</div>
                ) : (
                  tasks.map((task) => (
                    <div
                      key={task.id}
                      onClick={() => setSelectedTaskId(task.id)}
                      className={`ai-orc-task-row ${task.status}${selectedTaskId === task.id ? ' ai-orc-selected' : ''}`}
                    >
                      <div className="ai-orc-task-main">
                        <span className="ai-orc-task-name">{task.label}</span>
                        <span className="ai-orc-task-desc">{task.description}</span>
                        <span className={`ai-orc-task-chip ${statusChipClass(task.status)}`}>
                          {statusLabel(task.status)}
                        </span>
                      </div>
                      <div className="ai-orc-task-time">
                        {task.endedAt ? new Date(task.endedAt).toLocaleTimeString() : '—'}
                      </div>
                    </div>
                  ))
                )}
              </div>
              <div className="ai-orc-task-form">
                <input
                  className="ai-orc-input"
                  placeholder="Helper question (e.g. 'How does authentication work?')"
                  value={helperQuestion}
                  onChange={(e) => setHelperQuestion(e.target.value)}
                />
                <button
                  type="button"
                  className="btn ghost"
                  onClick={handleCreateHelper}
                  disabled={!helperQuestion.trim()}
                >
                  <span className="btn-text">Ask</span>
                </button>
              </div>
            </div>

            {/* Selected task detail */}
            {selectedTask && (
              <>
                <div className="ai-orc-section">
                  <div className="ai-orc-section-header">
                    <span className="ai-orc-section-title">Task Detail</span>
                    <span className={`ai-orc-chip ${statusChipClass(selectedTask.status)}`}>
                      {statusLabel(selectedTask.status)}
                    </span>
                  </div>
                  <div className="ai-orc-task-actions">
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={handleClarify}
                      disabled={selectedTask.status !== 'queued' && selectedTask.status !== 'awaiting-approval'}
                    >
                      <span className="btn-text">Clarify</span>
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={handlePlan}
                      disabled={selectedTask.status !== 'queued'}
                    >
                      <span className="btn-text">Plan</span>
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={handleImplement}
                      disabled={!plan || selectedTask.status !== 'queued'}
                    >
                      <span className="btn-text">Implement</span>
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={handleVerify}
                      disabled={selectedTask.status !== 'completed' && selectedTask.status !== 'failed'}
                    >
                      <span className="btn-text">Verify</span>
                    </button>
                  </div>
                </div>

                {/* Clarification */}
                {clarification && (
                  <div className="ai-orc-section">
                    <div className="ai-orc-section-header">
                      <span className="ai-orc-section-title">Clarification Needed</span>
                    </div>
                    <div className="ai-orc-muted">{clarification.reason}</div>
                    <div className="ai-orc-clarification-list">
                      {clarification.questions.map((q) => (
                        <div key={q.id} className="ai-orc-clarification-row">
                          <div className="ai-orc-clarification-question">{q.text}</div>
                          {q.type === 'multiple-choice' && q.options.length > 0 ? (
                            <div className="ai-orc-clarification-options">
                              {q.options.map((opt) => (
                                <button
                                  key={opt}
                                  className="btn tiny ghost"
                                  onClick={() => {
                                    // In a full UI, the user would select answers.
                                    // For MVP, auto-select is handled in handleRespondToClarification.
                                  }}
                                >
                                  {opt}
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="btn primary"
                      onClick={handleRespondToClarification}
                      disabled={!clarification}
                    >
                      <span className="btn-text">Submit Answers</span>
                    </button>
                  </div>
                )}

                {/* Plan */}
                {plan && (
                  <div className="ai-orc-section">
                    <div className="ai-orc-section-header">
                      <span className="ai-orc-section-title">Implementation Plan</span>
                    </div>
                    <div className="ai-orc-muted">{plan.summary}</div>
                    <div className="ai-orc-plan-details">{plan.details}</div>
                    <div className="ai-orc-plan-steps">
                      {plan.steps.map((step) => (
                        <div key={step.id} className="ai-orc-plan-step">
                          <span className={`ai-orc-plan-step-chip ${stepStatusClass(step.status)}`}>
                            {step.status}
                          </span>
                          <span className="ai-orc-plan-step-label">{step.label}</span>
                          <span className="ai-orc-plan-step-desc">{step.description}</span>
                          <span className="ai-orc-plan-step-files">
                            {step.files.join(', ')}
                          </span>
                        </div>
                      ))}
                    </div>
                    {plan.files.length > 0 && (
                      <div className="ai-orc-muted">Files: {plan.files.join(', ')}</div>
                    )}
                  </div>
                )}

                {/* Verification results */}
                {verificationResults.length > 0 && (
                  <div className="ai-orc-section">
                    <div className="ai-orc-section-header">
                      <span className="ai-orc-section-title">Verification Results</span>
                    </div>
                    {verificationResults.map((r) => (
                      <div key={`${r.check}-${r.taskId}`} className="ai-orc-verification-row">
                        <span className="ai-orc-verification-check">{r.check}</span>
                        <span className={`ai-orc-chip ${r.status === 'passed' ? 'ai-orc-chip-ok' : 'ai-orc-chip-error'}`}>
                          {r.status}
                        </span>
                        <span className="ai-orc-verification-output">{r.output.slice(0, 200)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {/* Approvals */}
            <div className="ai-orc-section">
              <div className="ai-orc-section-header">
                <span className="ai-orc-section-title">Pending Approvals</span>
              </div>
              {pendingApprovals.length === 0 ? (
                <div className="ai-orc-muted">No pending approvals.</div>
              ) : (
                <div className="ai-orc-approval-list">
                  {pendingApprovals.map((approval) => (
                    <div key={approval.id} className="ai-orc-approval-row">
                      <div className="ai-orc-approval-main">
                        <span className="ai-orc-approval-desc">{approval.description}</span>
                        <span className="ai-orc-approval-action">{approval.action}</span>
                        <span className={`ai-orc-chip ${approvalStatusClass(approval.status)}`}>
                          {approval.status}
                        </span>
                        {approval.action === 'write-file' && (
                          <span className="ai-orc-approval-path">{String(approval.params.path ?? '')}</span>
                        )}
                      </div>
                      <div className="ai-orc-approval-actions">
                        <button
                          type="button"
                          className="btn tiny primary"
                          onClick={() => void handleApprove(approval.id)}
                          title="Apply"
                        >
                          <span className="btn-text">Apply</span>
                        </button>
                        <button
                          type="button"
                          className="btn tiny ghost"
                          onClick={() => void handleReject(approval.id)}
                          title="Reject"
                        >
                          <span className="btn-text">Reject</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Helper chat */}
            <div className="ai-orc-section">
              <div className="ai-orc-section-header">
                <span className="ai-orc-section-title">Helper Chat</span>
              </div>
              {chatAnswer ? (
                <div className="ai-orc-chat-bubble ai-orc-chat-assistant">{chatAnswer}</div>
              ) : null}
              <div className="ai-orc-chat-input">
                <input
                  className="ai-orc-input"
                  placeholder="Ask a question about the project…"
                  value={helperChatQuestion}
                  onChange={(e) => setHelperChatQuestion(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleAsk();
                    }
                  }}
                  disabled={chatWorking}
                />
                <button
                  type="button"
                  className="btn primary"
                  onClick={handleAsk}
                  disabled={chatWorking || !helperChatQuestion.trim()}
                >
                  {chatWorking ? <span className="btn-text">Asking…</span> : <span className="btn-text">Ask</span>}
                </button>
              </div>
              {chatHistory.length > 0 && (
                <button
                  type="button"
                  className="btn tiny ghost"
                  onClick={() => {
                    setChatHistory([]);
                    setChatAnswer('');
                  }}
                  title="Clear chat"
                >
                  <span className="btn-text">Clear</span>
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
