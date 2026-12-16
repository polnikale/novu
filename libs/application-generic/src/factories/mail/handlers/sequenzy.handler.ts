import { SequenzyEmailProvider } from '@novu/providers';
import { ChannelTypeEnum, EmailProviderIdEnum, ICredentials } from '@novu/shared';
import { BaseEmailHandler } from './base.handler';

export class SequenzyHandler extends BaseEmailHandler {
  constructor() {
    super(EmailProviderIdEnum.Sequenzy, ChannelTypeEnum.EMAIL);
  }

  buildProvider(credentials: ICredentials, from?: string) {
    this.provider = new SequenzyEmailProvider({
      apiKey: credentials.apiKey as string,
      from: from || credentials.from,
      senderName: credentials.senderName,
    });
  }
}
