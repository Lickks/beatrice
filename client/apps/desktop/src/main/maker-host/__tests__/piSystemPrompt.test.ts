import { describe, expect, it } from 'vitest';

import { composePiSystemPrompt } from '../pi-host.js';
import { resolveHostBasePrompt } from '../host-prompt.js';
import piSystemPrompt from '../pi-system-prompt.md?raw';

describe('composePiSystemPrompt', () => {
  it('keeps the shared identity first and appends the Pi language behavior', () => {
    const prompt = composePiSystemPrompt(
      'You are Beatrice.',
      "Infer the user's primary language and use it for reasoning and user-facing content.",
    );

    expect(prompt).toBe(
      "You are Beatrice.\n\nInfer the user's primary language and use it for reasoning and user-facing content.",
    );
  });

  it('trims sections and omits empty ones', () => {
    expect(composePiSystemPrompt('  You are Beatrice.  ', '   ')).toBe('You are Beatrice.');
  });

  it('does not extend Claude/Codex Skill precedence into Pi', () => {
    const hostPrompt = resolveHostBasePrompt();
    expect(hostPrompt).toContain('You are Beatrice.');
    expect(hostPrompt).not.toContain('makecindy/cindy');
    expect(composePiSystemPrompt(hostPrompt, piSystemPrompt)).not.toContain(
      '## Skill source precedence',
    );
  });
});
