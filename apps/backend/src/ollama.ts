import type { ChatMessage, ModelInfo } from '@agentic-ide/contracts';

const DEFAULT_HOST = 'http://127.0.0.1:11434';
// CPU inference on the Jetson can spend tens of seconds on a cold model load
// and generation, so chat requests get a generous budget. Availability probes
// stay short so an unhealthy Ollama does not stall status checks.
const REQUEST_TIMEOUT_MS = 120_000;
const AVAILABILITY_TIMEOUT_MS = 10_000;

export interface OllamaOptions {
  host?: string;
  timeoutMs?: number;
}

interface OllamaModel {
  name: string;
  size: number;
  modified_at: string;
  digest: string;
}

interface OllamaChatRequest {
  model: string;
  messages: Array<{ role: string; content: string }>;
  stream?: boolean;
  format?: string;
  options?: Record<string, unknown>;
}

interface OllamaChatResponse {
  model: string;
  created_at: string;
  message: { role: string; content: string };
  done: boolean;
}

/**
 * Thin client for a local Ollama instance. All methods return structured
 * domain objects and degrade gracefully when Ollama is unavailable: callers
 * must check `isAvailable()` before invoking generation.
 *
 * Ollama is the initial inference provider for the AI Box. It runs as a
 * separate local process (or system service) and speaks a JSON-over-HTTP API.
 * The backend never shells out to `ollama`; it only makes HTTP calls.
 */
export class OllamaProvider {
  private readonly host: string;
  private readonly timeoutMs: number;
  private cachedAvailable: boolean | null = null;
  private availabilityCheckedAt = 0;

  constructor(options: OllamaOptions = {}) {
    this.host = options.host ?? DEFAULT_HOST;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** Base URL for Ollama (for display and debugging). */
  get baseUrl(): string {
    return this.host;
  }

  /**
   * Checks whether Ollama is reachable. Results are cached for 10 seconds to
   * avoid hammering a down instance on every status poll.
   */
  async isAvailable(): Promise<boolean> {
    const now = Date.now();
    if (this.cachedAvailable !== null && now - this.availabilityCheckedAt < 10_000) {
      return this.cachedAvailable;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        Math.min(this.timeoutMs, AVAILABILITY_TIMEOUT_MS),
      );
      const response = await fetch(`${this.host}/api/tags`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      clearTimeout(timer);
      this.cachedAvailable = response.ok;
      this.availabilityCheckedAt = now;
      return response.ok;
    } catch {
      this.cachedAvailable = false;
      this.availabilityCheckedAt = now;
      return false;
    }
  }

  /** Lists installed models. Throws if Ollama is unavailable. */
  async listModels(): Promise<ModelInfo[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const response = await fetch(`${this.host}/api/tags`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    clearTimeout(timer);
    if (!response.ok) {
      throw new Error(`Ollama /api/tags returned ${response.status}`);
    }
    const body = (await response.json()) as { models?: OllamaModel[] };
    return (body.models ?? []).map((model) => ({
      name: model.name,
      size: model.size,
      modifiedAt: model.modified_at,
      digest: model.digest,
    }));
  }

  /**
   * Sends a chat completion request and returns the assistant's reply.
   * `stream` defaults to false (single non-streaming response).
   * Throws if Ollama is unavailable or the request fails.
   */
  async chat(params: {
    model: string;
    messages: ChatMessage[];
    stream?: boolean;
  }): Promise<{ message: ChatMessage; model: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const request: OllamaChatRequest = {
      model: params.model,
      messages: params.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: false,
    };
    const response = await fetch(`${this.host}/api/chat`, {
      signal: controller.signal,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(request),
    });
    clearTimeout(timer);
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Ollama /api/chat returned ${response.status}${text ? `: ${text}` : ''}`);
    }
    const body = (await response.json()) as OllamaChatResponse;
    return {
      message: { role: 'assistant' as const, content: body.message.content ?? '' },
      model: body.model,
    };
  }

  /** Forces a fresh availability check on the next `isAvailable()` call. */
  invalidateAvailability(): void {
    this.cachedAvailable = null;
  }
}

export { DEFAULT_HOST };
