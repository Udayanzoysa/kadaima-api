import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { NotificationModule } from '../notification/notification.module';
import { AttendanceController } from './attendance.controller';
import { BillingController } from './billing.controller';
import { ClassesController } from './classes.controller';
import { LessonsController } from './lessons.controller';
import { PublicClassesController } from './public-classes.controller';
import { StudentClassesController } from './student-classes.controller';
import { AttendanceService } from './attendance.service';
import { BillingService } from './billing.service';
import { ClassesService } from './classes.service';
import { LessonsService } from './lessons.service';
import { PublicClassesService } from './public-classes.service';

@Module({
  imports: [PrismaModule, AuditModule, AuthModule, NotificationModule],
  controllers: [
    PublicClassesController,
    ClassesController,
    LessonsController,
    AttendanceController,
    BillingController,
    StudentClassesController,
  ],
  providers: [
    ClassesService,
    LessonsService,
    AttendanceService,
    BillingService,
    PublicClassesService,
  ],
  exports: [
    ClassesService,
    LessonsService,
    AttendanceService,
    BillingService,
    PublicClassesService,
  ],
})
export class ClassesModule {}
