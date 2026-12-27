const TELEGRAM_API_HOST = 'https://api.telegram.org';

export interface TelegramStatus {
  configured: boolean;
  missingKeys: string[];
  lastSentAtIso: string | null;
  lastError: string | null;
}

class TelegramNotifier {
  private lastSentAtIso: string | null = null;
  private lastError: string | null = null;

  private getCredentials(): { token: string; chatId: string } | null {
    const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
    if (!token || !chatId) return null;
    return { token, chatId };
  }

  getStatus(): TelegramStatus {
    const missingKeys: string[] = [];
    if (!(process.env.TELEGRAM_BOT_TOKEN || '').trim()) missingKeys.push('TELEGRAM_BOT_TOKEN');
    if (!(process.env.TELEGRAM_CHAT_ID || '').trim()) missingKeys.push('TELEGRAM_CHAT_ID');
    return {
      configured: missingKeys.length === 0,
      missingKeys,
      lastSentAtIso: this.lastSentAtIso,
      lastError: this.lastError,
    };
  }

  /**
   * Sends a plain-text alert via the official Telegram Bot API.
   * Never throws and never leaks credentials in logs or errors.
   */
  async sendAlert(message: string): Promise<boolean> {
    const creds = this.getCredentials();
    if (!creds) return false;

    const cleanText = String(message || '').slice(0, 3800);
    if (!cleanText) return false;

    try {
      const endpoint = `${TELEGRAM_API_HOST}/bot${creds.token}/sendMessage`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: creds.chatId,
          text: cleanText,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(8_000),
      });

      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { description?: string } | null;
        this.lastError = body?.description
          ? `Telegram HTTP ${res.status}: ${body.description.slice(0, 120)}`
          : `Telegram HTTP ${res.status}`;
        return false;
      }

      this.lastSentAtIso = new Date().toISOString();
      this.lastError = null;
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message.slice(0, 120) : 'Telegram network error';
      return false;
    }
  }
}

export const telegramNotifier = new TelegramNotifier();
