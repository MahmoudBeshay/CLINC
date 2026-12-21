import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationService } from './notification.service';
import { NoneSmsSender, SMS_SENDER, SmsSender } from './sms.sender';

/**
 * Global so every module can inject NotificationService. The SMS provider is
 * chosen from env (SMS_PROVIDER): only `none` ships in Phase 1 — a real
 * gateway is a drop-in SmsSender bound here when chosen (roadmap TBD).
 */
@Global()
@Module({
  providers: [
    NoneSmsSender,
    {
      provide: SMS_SENDER,
      useFactory: (config: ConfigService): SmsSender => {
        const provider = config.get<string>('SMS_PROVIDER') ?? 'none';
        if (provider === 'none') return new NoneSmsSender();
        // twilio/unifonic: provider chosen at go-live (docs/01-prd.md risks).
        throw new Error(`SMS_PROVIDER=${provider} has no implementation yet (see docs/01-prd.md)`);
      },
      inject: [ConfigService],
    },
    NotificationService,
  ],
  exports: [NotificationService, SMS_SENDER],
})
export class NotificationsModule {}
