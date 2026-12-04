import { Ncc8Service } from '@app/services/ncc8.service';
import { SongRequestService } from '@app/services/song-request.service';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Events } from 'mezon-sdk';
import { MessageButtonClicked } from 'mezon-sdk/dist/cjs/rtapi/realtime';

@Injectable()
export class EventListenerMessageButtonClicked {
  private readonly logger = new Logger(EventListenerMessageButtonClicked.name);

  constructor(
    private readonly ncc8Service: Ncc8Service,
    private readonly songRequest: SongRequestService,
  ) {}

  @OnEvent(Events.MessageButtonClicked)
  async handleMessageButtonClicked(
    payload: MessageButtonClicked,
  ): Promise<void> {
    try {
      const verified = this.ncc8Service.verifyClick(payload);
      if (!verified) return;
      if (verified.button_id.startsWith(SongRequestService.PREFIX)) {
        await this.songRequest.handleClick(verified);
        return;
      }
      await this.ncc8Service.ncc8SubmitFormController(verified);
    } catch (error) {
      this.logger.error('Message button clicked processing failed', error);
    }
  }
}
