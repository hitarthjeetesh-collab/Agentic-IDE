import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HelperAskParams,
  HelperAskResult,
  HelperConversation,
  HelperConversationMessage,
} from '@agentic-ide/contracts';
import { api, errorCode, errorMessage } from '../api';
import { CloseIcon, SparkIcon } from './Icons';

/**
 * Floating conversation bubble for the Helper Agent.
 *
 * Appears when the orb is clicked. Shows conversation history and an
 * input field for asking questions. The Helper is read-only - it can
 * explain, navigate, and search, but never modify project files.
 */
export function HelperBubble({
  isOpen,
  onClose,
  projectId,
}: {
  isOpen: boolean;
  onClose: () => void;
  projectId: string | null;
}) {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<HelperConversationMessage[]>([]);
  const [input, setInput] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Focus input when bubble opens
  useEffect(() => {
    if (isOpen) {
      inputRef.current?.focus();
    }
  }, [isOpen]);

  // Scroll to bottom of messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleAsk = useCallback(async () => {
    const question = input.trim();
    if (!question || working) return;

    setWorking(true);
    setError(null);

    const params: HelperAskParams = {
      projectId: projectId ?? '',
      taskId: null,
      conversationId,
      rootPath: projectId ?? '',
      question,
      history: messages.map((m) => ({
        role: m.role as 'user' | 'assistant' | 'system',
        content: m.content,
      })),
    };

    try {
      const result = await api.request('orchestration.helper.ask', params);

      // Set conversation ID from first response
      if (!conversationId && result.conversationId) {
        setConversationId(result.conversationId);
      }

      // Add assistant message
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', content: result.answer, createdAt: new Date().toISOString(), id: Date.now().toString(), conversationId: result.conversationId },
      ]);

      if (result.suggestsCoder) {
        setError('This looks like a code change request. I can help explain or forward it to the Coder.');
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setWorking(false);
      setInput('');
    }
  }, [input, working, projectId, conversationId, messages, api]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setInput(e.target.value);
    setError(null);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleAsk();
    }
  };

  const handleSendUserMessage = () => {
    const question = input.trim();
    if (!question) return;

    setInput('');
    setWorking(true);
    setError(null);

    const userMessage: HelperConversationMessage = {
      id: Date.now().toString(),
      conversationId: conversationId ?? '',
      role: 'user',
      content: question,
      createdAt: new Date().toISOString(),
    };

    setMessages((prev) => [...prev, userMessage]);

    const params: HelperAskParams = {
      projectId: projectId ?? '',
      taskId: null,
      conversationId,
      rootPath: projectId ?? '',
      question,
      history: messages.map((m) => ({
        role: m.role as 'user' | 'assistant' | 'system',
        content: m.content,
      })),
    };

    api.request('orchestration.helper.ask', params)
      .then((result) => {
        if (!conversationId && result.conversationId) {
          setConversationId(result.conversationId);
        }
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            content: result.answer,
            createdAt: new Date().toISOString(),
            id: Date.now().toString() + '1',
            conversationId: result.conversationId,
          },
        ]);
        if (result.suggestsCoder) {
          setError("This looks like a code change request. I can explain it or forward it to the Coder.");
        }
      })
      .catch((cause) => {
        setError(errorMessage(cause));
      })
      .finally(() => setWorking(false));
  };

  if (!isOpen) return null;

  return (
    <div className="helper-bubble">
      <div className="helper-bubble-header">
        <div className="helper-bubble-header-left">
          <SparkIcon size={14} />
          <span className="helper-bubble-title">Helper</span>
        </div>
        <button type="button" className="helper-bubble-close" onClick={onClose} title="Close">
          <CloseIcon size={14} />
        </button>
      </div>

      <div className="helper-bubble-messages">
        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`helper-message helper-message-${msg.role}`}
          >
            <span className="helper-message-role">
              {msg.role === 'user' ? 'You' : msg.role === 'assistant' ? 'Helper' : 'System'}
            </span>
            <span className="helper-message-content">{msg.content}</span>
          </div>
        ))}
        {working && (
          <div className="helper-message helper-message-assistant">
            <span className="helper-message-role">Helper</span>
            <span className="helper-message-content">Thinking...</span>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      <div className="helper-bubble-input">
        <input
          ref={inputRef}
          className="helper-bubble-input-field"
          placeholder="Ask me about your project…"
          value={input}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          disabled={working}
        />
        <button
          type="button"
          className="helper-bubble-send"
          onClick={handleSendUserMessage}
          disabled={working || !input.trim()}
        >
          <SparkIcon size={12} />
        </button>
      </div>

      {error && (
        <div className="helper-bubble-error">{error}</div>
      )}
    </div>
  );
}
