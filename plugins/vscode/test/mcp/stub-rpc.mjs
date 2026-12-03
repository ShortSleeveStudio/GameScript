// Stands in for the webview relay: records calls and answers like the UI would.
export const calls = [];
export const webviewRpc = {
  async call(tool, args) {
    calls.push({ tool, args });
    if (tool === 'list_conversations') return { ok: true, data: { conversations: [{ id: 1, name: 'Intro' }] } };
    return { ok: false, error: 'Conversation 999 not found' };
  },
};
