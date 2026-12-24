import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AIPanel } from '../src/renderer/components/AIPanel';

function renderPanel(projectId: string | null): string {
  return renderToStaticMarkup(
    createElement(AIPanel, {
      projectId,
      onClose: () => undefined,
      onToast: () => undefined,
    }),
  );
}

describe('AIPanel project selection', () => {
  it('prompts for a project only when none is open', () => {
    const markup = renderPanel(null);
    expect(markup).toContain('Open a project to use AI orchestration.');
    expect(markup).not.toContain('Inference (Ollama)');
  });

  it('renders the orchestration panel for an open project', () => {
    const markup = renderPanel('project-123');
    expect(markup).not.toContain('Open a project to use AI orchestration.');
    expect(markup).toContain('AI Orchestration');
    expect(markup).toContain('Inference (Ollama)');
  });
});
