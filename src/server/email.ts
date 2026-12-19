import type { XeeraConfig } from "./config";

export interface EmailResult {
  sent: boolean;
  reason: string | null;
}

/**
 * Send transactional email through Resend when configured. Xeera stays
 * functional without an email provider: callers decide how to surface the
 * reset link (dev only) or the generic "check your email" message.
 */
export async function sendEmail(
  config: XeeraConfig,
  message: { to: string; subject: string; text: string; html?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<EmailResult> {
  const { resendApiKey, from } = config.email;
  if (!resendApiKey) return { sent: false, reason: "email_not_configured" };
  try {
    const response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${resendApiKey}` },
      body: JSON.stringify({
        from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      // Keep the Resend error message (bounded) so failures are diagnosable in
      // the morning brief's email_reason and activity detail — never a secret.
      let detail = "";
      try {
        const raw = await response.text();
        const parsed = raw ? JSON.parse(raw) : null;
        const message = parsed && typeof parsed === "object" ? (parsed as { message?: unknown }).message : null;
        if (typeof message === "string" && message.trim()) detail = `: ${message.trim().slice(0, 160)}`;
      } catch { /* ignore body parse failures */ }
      return { sent: false, reason: `resend_http_${response.status}${detail}` };
    }
    return { sent: true, reason: null };
  } catch (error) {
    return { sent: false, reason: error instanceof Error ? error.name : "email_request_failed" };
  }
}

export function passwordResetEmail(input: { name: string; resetUrl: string }): { subject: string; text: string; html: string } {
  const safeName = input.name.trim() || "there";
  const subject = "Reset your Xeera password";
  const text = [
    `Hi ${safeName},`,
    "",
    "We received a request to reset your Xeera password. Open this link within 30 minutes to choose a new one:",
    input.resetUrl,
    "",
    "If you didn't ask for this, you can ignore this email — your password stays the same.",
    "",
    "— Xeera by Vaultio",
  ].join("\n");
  const html = `<p>Hi ${escapeHtml(safeName)},</p>
<p>We received a request to reset your Xeera password. Open the link below within 30 minutes to choose a new one:</p>
<p><a href="${escapeHtml(input.resetUrl)}">Reset your password</a></p>
<p>If you didn't ask for this, you can ignore this email — your password stays the same.</p>
<p>— Xeera by Vaultio</p>`;
  return { subject, text, html };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
