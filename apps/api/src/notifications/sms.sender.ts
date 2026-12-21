import { Injectable } from '@nestjs/common';

/**
 * SMS abstraction (docs/01-prd.md F10: "one gateway"; roadmap Phase 1:
 * "provider chosen at Phase 1"). Phase 1 ships the interface + `none`
 * provider; a real gateway is a drop-in implementation bound in
 * NotificationsModule when the provider is chosen.
 */
export abstract class SmsSender {
  abstract send(to: string, text: string): Promise<boolean>;
}

export const SMS_SENDER = Symbol('SMS_SENDER');

/**
 * Dev/test provider: records messages in an in-memory outbox instead of
 * sending. Tests and the dev gate read `NoneSmsSender.outbox` to verify
 * what the patient "received".
 */
@Injectable()
export class NoneSmsSender extends SmsSender {
  static outbox: { to: string; text: string }[] = [];

  async send(to: string, text: string): Promise<boolean> {
    NoneSmsSender.outbox.push({ to, text });
    return true;
  }
}
