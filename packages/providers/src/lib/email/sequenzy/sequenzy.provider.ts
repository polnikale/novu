import { EmailProviderIdEnum } from '@novu/shared';
import {
  ChannelTypeEnum,
  CheckIntegrationResponseEnum,
  IAttachmentOptions,
  ICheckIntegrationResponse,
  IEmailOptions,
  IEmailProvider,
  ISendMessageSuccessResponse,
  IVerifyCredentialsResponse,
  VerifyCredentialsStatusEnum,
} from '@novu/stateless';
import { BaseProvider, CasingEnum } from '../../../base.provider';
import { providerFetch } from '../../../utils/http';
import { WithPassthrough } from '../../../utils/types';
import {
  classifyHttpStatus,
  VERIFY_CREDENTIALS_TIMEOUT_MS,
  verifyCredentialsResponse,
} from '../../../utils/verify-credentials';

const SEQUENZY_API_URL = 'https://api.sequenzy.com/api/v1';

interface ISequenzyAttachment {
  filename: string;
  content: string;
  contentType: string;
  contentId?: string;
}

type ISequenzySendRequest = {
  from?: string;
  to: string | string[];
  subject: string;
  body?: string;
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: string;
  headers?: Record<string, string>;
  attachments?: ISequenzyAttachment[];
};

interface ISequenzyErrorBody {
  success?: boolean;
  error?: string;
  code?: string;
}

interface ISequenzySendResponse extends ISequenzyErrorBody {
  emailSendId?: string;
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char] ?? char);
}

export class SequenzyEmailProvider extends BaseProvider implements IEmailProvider {
  id = EmailProviderIdEnum.Sequenzy;
  protected casing: CasingEnum = CasingEnum.CAMEL_CASE;
  channelType = ChannelTypeEnum.EMAIL as ChannelTypeEnum.EMAIL;

  constructor(
    private config: {
      apiKey: string;
      from?: string;
      senderName?: string;
    }
  ) {
    super();
  }

  async sendMessage(
    options: IEmailOptions,
    bridgeProviderData: WithPassthrough<Record<string, unknown>> = {}
  ): Promise<ISendMessageSuccessResponse> {
    const senderName = options.senderName || this.config.senderName;
    const fromAddress = options.from || this.config.from;
    const from = this.formatFrom(fromAddress, senderName);

    // Extract bridge headers before casing transform so exact email header casing is preserved.
    const { headers: bridgeHeaders, ...bridgeData } = bridgeProviderData;
    const headers = {
      ...this.stringRecord(options.headers),
      ...this.stringRecord(bridgeHeaders),
    };

    const bodyContent = this.buildBody(options);
    const replyTo = this.normalizeReplyTo(options.replyTo);
    const attachments = this.mapAttachments(options.attachments);

    const mailData: ISequenzySendRequest = {
      ...(from ? { from } : {}),
      to: Array.isArray(options.to) ? options.to : [options.to],
      subject: options.subject,
      ...(bodyContent !== undefined ? { body: bodyContent } : {}),
      ...(options.cc?.length ? { cc: options.cc } : {}),
      ...(options.bcc?.length ? { bcc: options.bcc } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(attachments ? { attachments } : {}),
    };

    const { body, headers: passthroughHeaders } = this.transform<ISequenzySendRequest>(bridgeData, mailData);

    const response = await providerFetch(`${SEQUENZY_API_URL}/transactional/send`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
        ...passthroughHeaders,
      },
      body: JSON.stringify(body),
    });

    const payload = (await this.readJson(response)) as ISequenzySendResponse;

    if (!response.ok) {
      throw new Error(this.errorMessage(response.status, payload));
    }

    if (payload.success !== true || typeof payload.emailSendId !== 'string' || payload.emailSendId.length === 0) {
      throw new Error(payload.error || 'Sequenzy API did not return an emailSendId');
    }

    return {
      id: payload.emailSendId,
      date: new Date().toISOString(),
    };
  }

  /**
   * Lists transactional templates as a cheap, read-only key check without sending an email.
   * A 403 reporting a missing `transactional:read` scope still proves the key is valid (send-only key).
   */
  async verifyCredentials(): Promise<IVerifyCredentialsResponse> {
    try {
      const response = await providerFetch(
        `${SEQUENZY_API_URL}/transactional`,
        {
          method: 'GET',
          headers: this.authHeaders(),
        },
        { timeoutMs: VERIFY_CREDENTIALS_TIMEOUT_MS }
      );

      if (response.ok) {
        return verifyCredentialsResponse(VerifyCredentialsStatusEnum.VALID);
      }

      if (response.status === 403) {
        const payload = (await this.readJson(response)) as ISequenzyErrorBody;
        if (this.isMissingReadScopeError(payload)) {
          return verifyCredentialsResponse(VerifyCredentialsStatusEnum.VALID);
        }
      }

      return verifyCredentialsResponse(classifyHttpStatus(response.status));
    } catch {
      return verifyCredentialsResponse(VerifyCredentialsStatusEnum.UNREACHABLE);
    }
  }

  async checkIntegration(_options: IEmailOptions): Promise<ICheckIntegrationResponse> {
    try {
      const response = await providerFetch(
        `${SEQUENZY_API_URL}/transactional`,
        {
          method: 'GET',
          headers: this.authHeaders(),
        },
        { timeoutMs: VERIFY_CREDENTIALS_TIMEOUT_MS }
      );
      const payload = (await this.readJson(response)) as ISequenzyErrorBody;

      if (response.ok || (response.status === 403 && this.isMissingReadScopeError(payload))) {
        return {
          success: true,
          message: 'Integrated successfully!',
          code: CheckIntegrationResponseEnum.SUCCESS,
        };
      }

      return {
        success: false,
        message: this.errorMessage(response.status, payload),
        code:
          response.status === 401 ? CheckIntegrationResponseEnum.BAD_CREDENTIALS : CheckIntegrationResponseEnum.FAILED,
      };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : 'Sequenzy integration check failed',
        code: CheckIntegrationResponseEnum.FAILED,
      };
    }
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.apiKey}`,
      Accept: 'application/json',
    };
  }

  private formatFrom(fromAddress?: string, senderName?: string): string | undefined {
    const trimmedFrom = fromAddress?.trim();
    if (!trimmedFrom) {
      return undefined;
    }

    const trimmedName = senderName?.trim();
    if (trimmedName && !trimmedFrom.includes('<')) {
      return `${trimmedName} <${trimmedFrom}>`;
    }

    return trimmedFrom;
  }

  private buildBody(options: IEmailOptions): string | undefined {
    if (options.html) {
      return options.html;
    }

    if (options.text) {
      return `<pre>${escapeHtml(options.text)}</pre>`;
    }

    return undefined;
  }

  private normalizeReplyTo(replyTo?: string | string[]): string | undefined {
    if (Array.isArray(replyTo)) {
      return replyTo.find((value) => typeof value === 'string' && value.trim().length > 0)?.trim();
    }

    const trimmed = replyTo?.trim();

    return trimmed || undefined;
  }

  private mapAttachments(attachments?: IAttachmentOptions[]): ISequenzyAttachment[] | undefined {
    if (!attachments?.length) {
      return undefined;
    }

    const mapped = attachments
      .filter((attachment) => Boolean(attachment?.file))
      .map((attachment) => ({
        filename: attachment.name || 'attachment',
        content: Buffer.isBuffer(attachment.file)
          ? attachment.file.toString('base64')
          : Buffer.from(attachment.file).toString('base64'),
        contentType: attachment.mime || 'application/octet-stream',
        ...(attachment.cid ? { contentId: attachment.cid } : {}),
      }));

    return mapped.length > 0 ? mapped : undefined;
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return {};
    }
  }

  private errorMessage(status: number, payload?: ISequenzyErrorBody): string {
    return payload?.error || `Sequenzy request failed with status ${status}`;
  }

  private isMissingReadScopeError(payload?: ISequenzyErrorBody): boolean {
    return (
      typeof payload?.error === 'string' && /missing required scopes?:.*\btransactional:read\b/i.test(payload.error)
    );
  }

  private stringRecord(raw: unknown): Record<string, string> {
    const record: Record<string, string> = {};

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return record;
    }

    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string' && value.length > 0) {
        record[key] = value;
      }
    }

    return record;
  }
}
