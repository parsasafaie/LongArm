/**
 * claude.js — Adapter for Claude Web (claude.ai).
 * The editor is ProseMirror (contenteditable).
 */
(() => {
  'use strict';
  const WMB = globalThis.WMB;
 
  class ClaudeAdapter extends WMB.BaseAdapter {
    constructor() {
      super({
        id: 'claude',
        name: 'Claude',
        selectors: {
          composer: [
            'div[contenteditable="true"].ProseMirror',
            '[data-testid="chat-input"]',
            'fieldset div[contenteditable="true"]',
            'div[contenteditable="true"][role="textbox"]',
          ],
          sendButton: [
            'button[data-testid="chat-input-send"]',
            'button[aria-label="Send message"]',
            'button[aria-label="Enviar mensaje"]',
            'button[aria-label*="Send" i]',
            'button[aria-label*="Enviar" i]',
          ],
          // The current Claude DOM (verified live): one `transcript-row` per message, and every reply carries
          // `data-testid="assistant-message"` + `data-is-streaming`. The old class names are kept as fallbacks.
          assistantMessages: [
            '[data-testid="assistant-message"]',
            '.font-claude-response',
            '.font-claude-message',
            'div[data-is-streaming]',
          ],
          // The user's own turns: hide.js reads this list so the two can never drift apart. The element sits
          // INSIDE the visual bubble; hide.js climbs out of it before it puts a divider down.
          userMessages: [
            '[data-testid="user-message"]',
            '.font-user-message',
          ],
          stopButton: [
            'button[aria-label="Stop response"]',
            'button[aria-label="Detener respuesta"]',
            'button[aria-label*="Stop" i]',
            'div[data-is-streaming="true"]',
          ],
        },
      });
    }

    matches(hostname) {
      return hostname === 'claude.ai';
    }

    /**
     * Claude opens a new chat at `/new` and moves to `/chat/<id>` once the first reply starts. Without this,
     * that URL change was read as "another conversation" and the first reply's result was dropped.
     */
    isNewChatPath(path) {
      const p = String(path ?? '');
      return p === '' || p === '/' || p === '/new' || p === '/new/';
    }
  }

  WMB.registerAdapter(new ClaudeAdapter());
})();
