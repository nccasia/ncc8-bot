import { FormsService } from '@app/services/forms.service';
import { ReminderService } from '@app/services/reminder.service';
import { InternalScheduleCommand } from '@app/command/ncc8';
import { PingCommand } from '@app/command/ping.command';
import { ClientConfigService } from '@app/config/client.config';
import { BotGateway } from '@app/gateway/bot.gateway';
import {
  EventListenerChannelMessage,
  EventListenerMessageButtonClicked,
} from '@app/listeners';
import { CommandService } from '@app/services/command.service';
import { GoogleSheetsService } from '@app/services/google-sheets.service';
import { MessageCommand } from '@app/services/message-command.service';
import { MessageQueue } from '@app/services/message-queue.service';
import { Ncc8Service } from '@app/services/ncc8.service';
import { TasksService } from '@app/services/task.service';
import { ResourceConfigService } from '@app/services/resource-config.service';
import { ResourceConfig } from '@app/entities/resource-config.entity';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    TypeOrmModule.forFeature([ResourceConfig]),
  ],
  providers: [
    BotGateway,
    ClientConfigService,
    ConfigService,
    CommandService,
    MessageQueue,
    MessageCommand,
    GoogleSheetsService,
    TasksService,
    Ncc8Service,
    FormsService,
    ReminderService,
    ResourceConfigService,

    // Listeners
    EventListenerChannelMessage,
    EventListenerMessageButtonClicked,

    // Commands
    PingCommand,
    InternalScheduleCommand,
  ],
  controllers: [],
})
export class BotModule {}
