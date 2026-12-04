import { FormsService } from '@app/services/forms.service';
import { Ncc8Service } from '@app/services/ncc8.service';
import { ReminderService } from '@app/services/reminder.service';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Events } from 'mezon-sdk';
import { MessageButtonClicked } from 'mezon-sdk/dist/cjs/rtapi/realtime';

type Route = [string, (p: MessageButtonClicked) => Promise<unknown>];

@Injectable()
export class EventListenerMessageButtonClicked {
  private readonly logger = new Logger(EventListenerMessageButtonClicked.name);
  private readonly routes: Route[];
  // ponytail: in-memory lock per form message, single bot instance only
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly ncc8Service: Ncc8Service,
    forms: FormsService,
    reminders: ReminderService,
  ) {
    this.routes = [
      ...ncc8Service.routes(),
      ['f_', (p) => forms.handleClick(p)],
      ['fe_', (p) => forms.handleEditorClick(p)],
      ['rm_', (p) => reminders.handleClick(p)],
    ];
  }

  @OnEvent(Events.MessageButtonClicked)
  async handleMessageButtonClicked(
    payload: MessageButtonClicked,
  ): Promise<void> {
    const p = this.ncc8Service.verifyClick(payload);
    if (!p) return;
    const handler = this.routes.find(([prefix]) =>
      p.button_id.startsWith(prefix),
    )?.[1];
    // The form stays clickable until it is deleted, so double-clicks arrive mid-processing.
    if (!handler || this.inFlight.has(p.message_id)) return;
    const tag = `button=${p.button_id} form=${p.message_id} user=${p.user_id}`;
    this.inFlight.add(p.message_id);
    const start = Date.now();
    try {
      await handler(p);
    } catch (error) {
      this.ncc8Service.ncc8Log(
        error,
        `Error handling button ${p.button_id.split('_').slice(0, 2).join('_')}:`,
      );
    } finally {
      this.inFlight.delete(p.message_id);
      this.logger.log(`[form] ${tag} done in ${Date.now() - start}ms`);
    }
  }
}
