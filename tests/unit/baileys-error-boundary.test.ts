import { describe, expect, it, vi } from 'vitest';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { BaileysWhatsAppAdapter } from '../../src/whatsapp/baileys-client.js';

const config = {
  WHATSAPP_AUTH_DIR: 'unused',
  MAX_MEDIA_BYTES: 1024,
  LOG_LEVEL: 'error' as const,
  NODE_ENV: 'test' as const
};

class TestAdapter extends BaileysWhatsAppAdapter {
  invoke(socket: WASocket, messages: WAMessage[]): Promise<void> {
    return this.handleUpsert(socket, { type: 'notify', messages });
  }
}

class ReconnectTestAdapter extends BaileysWhatsAppAdapter {
  openedSockets = 0;

  reconnect(): Promise<void> {
    return this.scheduleReconnect();
  }

  protected override async openSocket(): Promise<void> {
    this.openedSockets += 1;
  }
}

function message(id: string, content: WAMessage['message']): WAMessage {
  return {
    key: { remoteJid: '120000000001@g.us', id, fromMe: false },
    messageTimestamp: 1,
    pushName: 'Synthetic',
    message: content
  };
}

function socket(): WASocket {
  return {
    logger: {},
    updateMediaMessage: vi.fn()
  } as unknown as WASocket;
}

describe('Baileys inbound error boundaries', () => {
  it('halts after 100 reconnect attempts and reports the closed state', async () => {
    const warn = vi.fn();
    const fatal = vi.fn();
    const adapter = new ReconnectTestAdapter(config, {
      sleep: async () => undefined,
      random: () => 0,
      logger: { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn, fatal }
    });
    const stateChanges: Array<{ status: string; reason?: string }> = [];
    adapter.onConnectionChange((status, reason) => stateChanges.push({ status, reason }));
    await adapter.connect();

    for (let attempt = 0; attempt < 100; attempt += 1) {
      await adapter.reconnect();
    }
    await adapter.reconnect();

    expect(adapter.openedSockets).toBe(101);
    expect(warn).toHaveBeenCalledTimes(100);
    expect(fatal).toHaveBeenCalledWith(
      { attempt: 100, maxAttempts: 100 },
      'WhatsApp reconnect limit reached; automatic reconnection halted'
    );
    expect(stateChanges.at(-1)).toEqual({ status: 'close', reason: 'reconnect_limit_reached' });
  });

  it('catches media download failures and continues with subsequent messages', async () => {
    const error = vi.fn();
    const downloadMedia = vi.fn().mockRejectedValue(new Error('media unavailable'));
    const adapter = new TestAdapter(config, {
      downloadMedia,
      logger: { debug: vi.fn(), info: vi.fn(), error, warn: vi.fn(), fatal: vi.fn() }
    });
    const handled: string[] = [];
    adapter.onMessage(async item => { handled.push(item.messageId); });

    await expect(adapter.invoke(socket(), [
      message('media-failure', { imageMessage: { mimetype: 'image/jpeg', caption: 'caption' } }),
      message('after-media-failure', { conversation: 'later message' })
    ])).resolves.toBeUndefined();

    expect(downloadMedia).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
    expect(handled).toEqual(['after-media-failure']);
  });

  it('catches normalization failures and continues with subsequent messages', async () => {
    const error = vi.fn();
    const normalizeMessageContent = vi.fn()
      .mockImplementationOnce(() => { throw new Error('invalid message shape'); })
      .mockImplementation((content) => content);
    const adapter = new TestAdapter(config, {
      normalizeMessageContent,
      logger: { debug: vi.fn(), info: vi.fn(), error, warn: vi.fn(), fatal: vi.fn() }
    });
    const handled: string[] = [];
    adapter.onMessage(async item => { handled.push(item.messageId); });

    await expect(adapter.invoke(socket(), [
      message('normalization-failure', { conversation: 'bad' }),
      message('after-normalization-failure', { conversation: 'later message' })
    ])).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledOnce();
    expect(handled).toEqual(['after-normalization-failure']);
  });

  it('classifies a resolved send without an outgoing ID as ambiguous', async () => {
    const adapter = new BaileysWhatsAppAdapter(config);
    const sendMessage = vi.fn().mockResolvedValue({ key: {} });
    const sendSocket = { ...socket(), sendMessage } as unknown as WASocket;
    Reflect.set(adapter, 'socket', sendSocket);
    Reflect.set(adapter, 'status', 'open');

    await expect(adapter.sendMessage(
      '120000000002@g.us',
      { type: 'TEXT', text: 'Synthetic announcement' }
    )).rejects.toMatchObject({
      name: 'WhatsAppAmbiguousOutcomeError',
      failureKind: 'ambiguous'
    });
    expect(sendMessage).toHaveBeenCalledOnce();
  });
});
