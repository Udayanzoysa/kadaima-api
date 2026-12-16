import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';

export enum AdminPasswordResetDelivery {
  EMAIL = 'email',
  MANUAL = 'manual',
}

export class AdminPasswordResetDto {
  @ApiProperty({ enum: AdminPasswordResetDelivery })
  @IsEnum(AdminPasswordResetDelivery)
  delivery: AdminPasswordResetDelivery;
}
