import type {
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
} from '@agentic-ide/contracts';
import { Intelligence } from './intelligence';
import { OllamaProvider } from './ollama';
import { Scheduler } from './scheduler';

/**
 * The Helper Agent: a read-only AI assistant that answers questions, explains
 * project code, navigates the IDE, and provides guidance.
 *
 * The Helper NEVER modifies project files or executes terminal commands. All
 * operations are read-only. If a user asks for code changes, the Helper offers
 * to forward the request to the Coder instead.
 */
export class HelperAgent {
  private readonly ollama: OllamaProvider;
  private readonly intelligence: Intelligence;
  private readonly scheduler: Scheduler;

  // Helper settings stored in memory (backed by scheduler's DB in production)
  private settings: HelperSettings = { askBeforeModify: true };

  constructor(ollama: OllamaProvider, intelligence: Intelligence, scheduler: Scheduler) {
    this.ollama = ollama;
    this.intelligence = intelligence;
    this.scheduler = scheduler;
  }

  // =========================================================================
  // Conversations
  // =========================================================================

  createConversation(params: HelperConversationCreateParams): HelperConversation {
    return this.scheduler.createConversation(params);
  }

  listConversations(projectId: string | null): HelperConversation[] {
    return this.scheduler.listConversations(projectId);
  }

  getConversation(conversationId: string): {
    conversation: HelperConversation;
    messages: HelperConversationMessage[];
  } | null {
    return this.scheduler.getConversation(conversationId);
  }

  deleteConversation(conversationId: string): boolean {
    return this.scheduler.deleteConversation(conversationId);
  }

  // =========================================================================
  // Ask (Q&A)
  // =========================================================================

  async ask(params: HelperAskParams): Promise<HelperAskResult> {
    const available = await this.ollama.isAvailable();
    if (!available) {
      throw new Error('Ollama is unavailable; AI features are offline.');
    }

    // Gather project context from intelligence index
    let context = '';
    const projectRoot = params.rootPath || params.projectId;
    if (projectRoot) {
      try {
        const intelResult = this.intelligence.query(
          { projectId: params.projectId ?? '', query: params.question, limit: 10 },
          projectRoot,
        );
        console.error(`DEBUG ask: projectRoot=${projectRoot}, query=${params.question}, symbols found=${intelResult.symbols.length}`);
        intelResult.symbols.forEach(s => console.error(`DEBUG ask: symbol=${s.name}, path=${s.path}, kind=${s.kind}`));
        if (intelResult.symbols.length > 0) {
          context = '\n\nRelevant project symbols:\n' +
            intelResult.symbols.map((s) => `- ${s.name} (${s.kind}) in ${s.path}:${s.line}`).join('\n');
        }
      } catch {
        console.error(`DEBUG ask: intelligence.query error`);
      }
    } else {
      console.error(`DEBUG ask: no projectRoot`);
    }

    const model = params.model ?? (await this.defaultModel());
    const response = await this.ollama.chat({
      model,
      messages: [
        { role: 'system', content: 'You are a helpful coding assistant answering questions about a project. Be concise and reference specific files and symbols when relevant.' + context },
        ...params.history,
        { role: 'user', content: params.question },
      ],
    });

    const answer = response.message.content;

    // Store conversation
    let conversationId = params.conversationId;
    if (!conversationId) {
      const conv = this.scheduler.createConversation({
        projectId: params.projectId,
        title: params.question.slice(0, 60),
      });
      conversationId = conv.id;
    }
    this.scheduler.addConversationMessage(conversationId, 'user', params.question);
    this.scheduler.addConversationMessage(conversationId, 'assistant', answer);

    const suggestsCoder = this.suggestsCoderAction(params.question);

    return {
      conversationId,
      answer,
      model,
      findings: [],
      suggestsCoder,
    };
  }

  // =========================================================================
  // Search (global search across project files)
  // =========================================================================

  async search(params: HelperSearchParams): Promise<{ results: HelperSearchResult[] }> {
    const results: HelperSearchResult[] = [];

    // Search project files using intelligence indexer
    if (params.projectId) {
      // Note: projectId here is the host project ID (daemon namespace).
      // The intelligence indexer works on file system roots, so we need the
      // root path. For now, we use the projectId as a root path hint.
      // In production, the daemon should resolve projectId -> rootPath.
      try {
        const intelResult = this.intelligence.query(
          { projectId: params.projectId, query: params.query, limit: params.limit ?? 20 },
          params.projectId,
        );
        for (const symbol of intelResult.symbols) {
          results.push({
            type: 'file',
            id: symbol.id,
            title: symbol.name,
            subtitle: `${symbol.path}:${symbol.line}`,
            path: symbol.path,
            action: `open:${symbol.path}`,
          });
        }
      } catch {
        // Intelligence may not be indexed yet; fall back to empty results.
      }
    }

    // Always offer "Ask Helper" for natural-language queries
    results.push({
      type: 'command-palette',
      id: 'helper.ask',
      title: 'Ask Helper',
      subtitle: params.query,
      path: null,
      action: 'helper.ask',
    });

    return { results };
  }

  // =========================================================================
  // Navigation (read-only)
  // =========================================================================

  async navigate(params: HelperNavigateParams): Promise<HelperNavigateResult> {
    // The Helper does not directly execute navigation; it returns a result
    // that the UI interprets to open panels, files, settings, etc.
    switch (params.target.type) {
      case 'file':
        return {
          opened: true,
          message: `Open ${params.target.path}`,
        };
      case 'panel':
        return {
          opened: true,
          message: `Open ${params.target.panel} panel`,
        };
      case 'setting':
        return {
          opened: true,
          message: `Open setting: ${params.target.setting}`,
        };
      case 'command':
        return {
          opened: true,
          message: `Run command: ${params.target.command}`,
        };
    }
  }

  // =========================================================================
  // Settings
  // =========================================================================

  getSettings(): HelperSettings {
    return { ...this.settings };
  }

  setSettings(params: Partial<HelperSettings>): HelperSettings {
    this.settings = { ...this.settings, ...params };
    return { ...this.settings };
  }

  private async defaultModel(): Promise<string> {
    try {
      const models = await this.ollama.listModels();
      if (models.length > 0) return models[0]!.name;
    } catch {
      // Fall through to default
    }
    return 'qwen3:latest';
  }

  /** Heuristic: does the user's question seem to ask for code changes? */
  private suggestsCoderAction(question: string): boolean {
    const lower = question.toLowerCase();
    const changeKeywords = [
      'change',
      'modify',
      'edit',
      'rewrite',
      'refactor',
      'fix',
      'update',
      'add',
      'create',
      'delete',
      'remove',
      'implement',
      'write',
      'generate',
    ];
    return changeKeywords.some((kw) => lower.includes(kw));
  }
}
